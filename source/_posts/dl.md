---
title: dl
date: 2026-11-12 12:01:00
updated: 2026-11-30 00:56:29
comments: true
---
## 4. Optimisation and regularisation

### Batch gradient descent

### Stochastic gradient descent

### Mini-batch gradient descent

### Momentum

### Nesterov momentum

### Delta-bar-delta

### AdaGrad

### RMSProp

### adam

### L1 Regularisation

### L2 Regularisation

### Dataset Augmentation & Early Stopping & Dropout

### Weight Initialisation

#### Weight Asymmetricity：

权重初始化相同，输入相同，则梯度也相同，导致权重的值一直保持相同，相当于只有一个神经元在发挥作用

#### 随机初始化：

直接随机初始化，容易导致梯度消失 / 梯度爆炸

因此可以尽可能维持每一层输入和输出的方差一致

$$
\operatorname{Var}(h^{(l+1)})
\approx
\operatorname{Var}(h^{(l)})
$$

假设一个神经元有 $m$ 个输入：
$$
z=w_1x_1+w_2x_2+\cdots+w_mx_m
$$

也就是：
$$
z=\sum_{i=1}^{m}w_ix_i
$$

假设权重与输入相互独立、均值为 0，各项之间也不相关，那么：
$$
\operatorname{Var}(z)
=m\operatorname{Var}(w)\operatorname{Var}(x)
$$

我们希望输出和输入的方差保持一致：
$$
\operatorname{Var}(z)=\operatorname{Var}(x)
$$

代入：

$$
m\operatorname{Var}(w)\operatorname{Var}(x)
=
\operatorname{Var}(x)
$$

消去相同的项：
$$
\operatorname{Var}(w)=\frac{1}{m}
$$

因此，权重的标准差应该为：
$$
\operatorname{Std}(w)=\sqrt{\frac{1}{m}}
$$

**Xavier Initialisation：** 适用于 Tanh 等激活函数

fan_in（$m$）：这一层的输入数量



fan_out（$n$）：这一层的输出数量

刚才我们推导出了：
$$
\operatorname{Var}(w)=\frac{1}{m}
$$

但这是从 Forward 的角度推导的，如果从 Backward 的角度推导，希望反向传播时梯度的方差也保持不变，就会得到类似的结果：
$$
\operatorname{Var}(w)=\frac{1}{n}
$$

Xavier 的经典思路是在两者之间进行折中：
$$
\operatorname{Var}(w)=\frac{2}{m+n}
$$

均匀分布：
$$
w\sim U(-a,a)
$$

均匀分布的方差为：
$$
\operatorname{Var}(w)=\frac{a^2}{3}
$$

因此：
$$
\frac{a^2}{3}=\frac{2}{m+n}
$$

得到：
$$
w\sim U\left(
-\sqrt{\frac{6}{m+n}},
\sqrt{\frac{6}{m+n}}
\right)
$$

同理高斯分布：
$$
w\sim\mathcal N\left(0,\sqrt{\frac{1}{m}}\right)
$$

**He Initialisation：** 主要针对 ReLU 激活函数

假设输入分布关于 0 对称，那么大约有一半的输入会被 ReLU 置为 0，所以，为了补偿 ReLU 带来的影响，我们将初始化权重的方差扩大两倍

$$
w\sim\mathcal N\left(0,\sqrt{\frac{2}{m}}\right)
$$

同理均匀分布：

$$
w\sim U\left(
-4\sqrt{\frac{6}{m+n}},
4\sqrt{\frac{6}{m+n}}
\right)
$$

#### Data Pre-processing

Unit Normalisation（Standardization 标准化 或 Z-score Normalization）

$$
x'=\frac{x-\mu}{\sigma}
$$

$$
\mu=\frac1N\sum_{i=1}^{N}x_i
$$

$$
\sigma=\sqrt{\frac1N\sum_{i=1}^{N}(x_i-\mu)^2}
$$



### Batch normalisation


普通神经网络：
$$
z=Wx+b
$$

$$
h=\operatorname{ReLU}(z)
$$

加入 BN 后：
$$
z=Wx+b
$$

$$
y=\operatorname{BN}(z)
$$

$$
h=\operatorname{ReLU}(y)
$$

**计算过程：**

对于每个神经元，对batch内的所有样本的值进行归一化

假设对于某个神经元它在一个 Batch 中的输出是 $z$ :

$$
\mu_B=\frac1m\sum_{i=1}^{m}z_i
$$

$$
\sigma_B^2=\frac1m\sum_{i=1}^{m}(z_i-\mu_B)^2
$$

$$
\hat z_i=\frac{z_i-\mu_B}{\sqrt{\sigma_B^2+\epsilon}}
$$

其中 $m$ 是 Batch Size， $\epsilon$ 是一个非常小的常数，防止分母为 0

标准化之后，BN 还会进行一次线性变换：
$$
y_i=\gamma\hat z_i+\beta
$$

其中：
- $\gamma$：Scale，控制输出的尺度
- $\beta$：Shift，控制输出的中心位置

它们都是可学习参数（Learnable Parameters），与普通网络的权重一样，通过反向传播和梯度下降更新

一般初始化为：
$$
\gamma=1,\qquad\beta=0
$$

最后再将结果传入激活函数

**Inference 阶段：**

不再计算当前 Batch 的均值和方差，而是使用训练期间积累的历史统计量：
$$
\boxed{
\hat z=
\frac{z-\mu_{\text{running}}}
{\sqrt{\sigma_{\text{running}}^2+\epsilon}}
}
$$

最后依然使用训练好的 $\gamma$ 和 $\beta$

## CNN

